/**
 * J02 US-J02.9 (row stock-job): goods taken from the store for a customer's job. The one rule both movement engines ask
 * (J02 `inventoryMove`, D01 `recordStockMove`) before they write a row that names a project.
 *
 * Goods that come back undo ONE issue of the same job: the engine finds it and writes the link of D01 §11, so J03 reads
 * the two as a pair and the goods keep the cost they had. §H-TENANT on every query; nothing here writes.
 */
import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { guardProjectOpen } from '../time/policy.js';

export const ON_PROJECTS_SETTING = 'stock.on_projects';

/** What a movement for a job carries beside its goods. */
export interface ProjectStamp {
  projectId: string;
  phaseId: string | null;
  reason: string | null;
}

export interface ProjectAsk {
  projectId?: string | null;
  phaseId?: string | null;
  projectReason?: string | null;
}

/** The movement as it is about to be written, with its stored sign. */
interface JobMovement {
  itemId: string;
  locationId: string;
  lotId: string | null;
  serialId: string | null;
  qty: number;
  movementType: string;
  unitCostMinor: number | null;
  day: string;
}

export interface OpenIssue {
  movementId: string;
  locationId: string;
  lotId: string | null;
  serialId: string | null;
  phaseId: string | null;
  day: string;
  openQty: number;
}

const text = (v: unknown): string | null => (typeof v === 'string' && v.trim().length > 0 ? v.trim() : null);

/** The goods of one item still out for a project on `day`: unbilled before billed, then the latest first. */
export function openIssues(ctx: WorkspaceContext, projectId: string, itemId: string, day: string): OpenIssue[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT m.id AS movementId, m.location_id AS locationId, m.lot_id AS lotId, m.serial_id AS serialId, m.phase_id AS phaseId,
              m.moved_at AS day,
              -m.qty - COALESCE((SELECT SUM(r.qty) FROM stock_movement r
                                  WHERE r.workspace_id = m.workspace_id AND r.ref_movement_id = m.id AND r.reason = 'return' AND r.qty > 0), 0) AS openQty
         FROM stock_movement m
        WHERE m.workspace_id = ? AND m.project_id = ? AND m.item_id = ? AND m.qty < 0 AND m.moved_at <= ?
        ORDER BY EXISTS (SELECT 1 FROM stock_movement_billing b
                          WHERE b.workspace_id = m.workspace_id AND b.movement_id = m.id AND b.released_at IS NULL),
                 m.moved_at DESC, m.created_at DESC, m.id DESC`,
    )
    .all(ctx.workspaceId, projectId, itemId, day) as OpenIssue[];
  return rows.filter((r) => r.openQty > 0);
}

/** What of one taking is still at the job, and the invoice line that bills it. */
export function goodsStillOut(ctx: WorkspaceContext, movementId: string): unknown {
  return ctx.store.db
    .prepare(
      `SELECT -m.qty - COALESCE((SELECT SUM(r.qty) FROM stock_movement r
                                  WHERE r.workspace_id = m.workspace_id AND r.ref_movement_id = m.id AND r.reason = 'return' AND r.qty > 0), 0) AS openQty,
              (SELECT b.invoice_line_id FROM stock_movement_billing b
                WHERE b.workspace_id = m.workspace_id AND b.movement_id = m.id AND b.released_at IS NULL) AS invoiceLineId
         FROM stock_movement m WHERE m.workspace_id = ? AND m.id = ?`,
    )
    .get(ctx.workspaceId, movementId);
}

/**
 * Judge the job a movement names. `stamp` is null when it names none; `cancels` is the issue a return undoes. Asked
 * after the replay (a movement booked while the project was open still answers) and before any write.
 */
export function projectOfMovement(
  ctx: WorkspaceContext,
  ask: ProjectAsk,
  m: JobMovement,
): { stamp: ProjectStamp | null; cancels: string | null } | { refusal: Result } {
  const projectId = text(ask.projectId);
  const named = (['projectId', 'phaseId', 'projectReason'] as const).find((f) => text(ask[f]) !== null);
  if (named === undefined) return { stamp: null, cancels: null };
  if (getSetting<string>(ctx, ON_PROJECTS_SETTING) !== 'on') return { refusal: err('feature_off', { setting: ON_PROJECTS_SETTING, field: named }) };
  if (projectId === null) return { refusal: err('invalid_input', { field: 'projectId', reason: `${named} needs a project` }) };
  const back = m.movementType === 'return' && m.qty > 0;
  if (m.movementType !== 'issue' && !back) {
    return { refusal: err('project_not_on_this_movement', { movementType: m.movementType, allowed: ['issue', 'return'] }) };
  }
  const project = ctx.store.db
    .prepare('SELECT id, status, is_template FROM project WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, projectId) as { id: string; status: string; is_template: number | null } | undefined;
  if (project === undefined) return { refusal: err('project_not_found', { projectId }) };
  const phaseId = text(ask.phaseId);
  if (
    phaseId !== null &&
    ctx.store.db.prepare('SELECT 1 FROM project_phase WHERE workspace_id = ? AND id = ? AND project_id = ?').get(ctx.workspaceId, phaseId, projectId) === undefined
  ) {
    return { refusal: err('phase_not_found', { phaseId, projectId }) };
  }
  if (project.is_template === 1) return { refusal: err('project_is_template', { projectId }) };
  const reason = text(ask.projectReason);
  // The rule hours obey (`time.closed_project`), with this verb's own field for the reason.
  const shut = guardProjectOpen(ctx, project, reason) as (Result & { needs?: string }) | null;
  if (shut !== null) return { refusal: shut.needs === undefined ? shut : ({ ...shut, needs: 'projectReason' } as Result) };
  if (!back) return { stamp: { projectId, phaseId, reason }, cancels: null };

  if (m.unitCostMinor !== null) return { refusal: err('invalid_input', { field: 'unitCostMinor', reason: 'goods that come back keep the cost they left at' }) };
  const open = openIssues(ctx, projectId, m.itemId, m.day);
  const issue = open.find(
    (o) =>
      o.locationId === m.locationId && o.lotId === m.lotId && o.serialId === m.serialId && (phaseId === null || o.phaseId === phaseId) && o.openQty >= m.qty,
  );
  if (issue === undefined) return { refusal: err('project_return_unmatched', { projectId, itemId: m.itemId, qty: m.qty, open }) };
  return { stamp: { projectId, phaseId: issue.phaseId, reason }, cancels: issue.movementId };
}

/** Is a stored movement for the job this call names? A return may leave the phase to the issue it undoes. */
export function sameProject(found: { projectId?: string; phaseId?: string; qty: number }, ask: ProjectAsk): boolean {
  if ((found.projectId ?? null) !== text(ask.projectId)) return false;
  const phaseId = text(ask.phaseId);
  return (found.phaseId ?? null) === phaseId || (found.qty > 0 && phaseId === null);
}

/** Goods came back although an invoice line bills them: which invoice. Null for every other movement. */
export function billedGoodsWarning(
  ctx: WorkspaceContext,
  m: { id: string; projectId?: string; qty: number },
): { code: 'goods_already_billed'; movementId: string; invoiceId: string; number: string | null; status: string } | null {
  if (m.projectId === undefined || m.qty <= 0) return null;
  const row = ctx.store.db
    .prepare(
      `SELECT b.movement_id AS movementId, d.id AS invoiceId, d.number AS number, d.status AS status
         FROM stock_movement r
         JOIN stock_movement_billing b ON b.workspace_id = r.workspace_id AND b.movement_id = r.ref_movement_id AND b.released_at IS NULL
         JOIN document d ON d.workspace_id = b.workspace_id AND d.id = b.invoice_id
        WHERE r.workspace_id = ? AND r.id = ?`,
    )
    .get(ctx.workspaceId, m.id) as { movementId: string; invoiceId: string; number: string | null; status: string } | undefined;
  return row === undefined ? null : { code: 'goods_already_billed', ...row };
}
