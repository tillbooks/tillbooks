/**
 * B00 US-B00.15, B02 US-B02.35 (projekte-2): THE KOSTENDACH of a project billed by the hour, «by hours, at most
 * CHF 8'000». The one reader of the ceiling and of what stands against it: the invoice from hours (`billing/`), the
 * Pendenz at `billing.ceiling_alert_percent` and time capture (`projects.ceiling_entry`) all ask here.
 *
 *  - The ceiling is net of VAT, in the project's currency: `project.ceiling_minor` plus the additions that raise it.
 *  - BILLED is read from the invoices as they stand, never from a counter: the net of every line that carries hours of
 *    this project, or carried them until they were given back, on a draft too, less what the standing credit notes took
 *    off those lines. A cancelled invoice and a line removed from a draft therefore free their share by themselves; a
 *    line that still stands counts, also when its hours are open again. A Mandat bills on its own terms and its invoices
 *    do not count. An invoice in another currency than the project's is named apart, never added.
 *  - It counts hours. Expenses, travel and phase fees are agreed beside it.
 * A pure read, §H-TENANT on every statement.
 */

import type { WorkspaceContext } from '../context.js';
import { mandateCoverage } from '../retainers/coverage.js';
import { entryValueMinor } from '../time/time.js';
import { billedMinutesOf } from '../time/policy.js';
import { getSetting } from '../settings/settings.js';
import { lineGross } from '../sales/lineAmount.js';
import { givenBackSql } from '../sales/creditLine.js';
import { additionSums } from './additions.js';

export interface CeilingProject {
  id: string;
  currency: string;
  billing_method?: string | null;
  ceiling_minor?: number | null;
}

/** The ceiling that holds now, additions included; null for a project without one or one not billed by the hour. */
export function ceilingMinorOf(ctx: WorkspaceContext, project: CeilingProject): number | null {
  if (typeof project.ceiling_minor !== 'number' || (project.billing_method ?? 'hourly') !== 'hourly') return null;
  return project.ceiling_minor + additionSums(ctx, project.id).ceilingMinor;
}

/**
 * WHICH INVOICE LINE BILLS HOURS OF WHICH PROJECT (`line_id`, `project_id`), the one answer for the figures, the hints
 * and the sentence on the line: the lines that hold hours now, and the lines whose hours were given back, with the
 * project they were billed on (an hour given back can be moved or deleted, the line still says what it says). Two
 * parameters, the workspace both times. A release row from before `project_id` asks the entry.
 */
export const HOURS_LINES_SQL = `SELECT te.invoice_line_id AS line_id, te.project_id FROM time_entry te WHERE te.workspace_id = ? AND te.invoice_line_id IS NOT NULL
  UNION SELECT r.invoice_line_id, COALESCE(r.project_id, e.project_id) FROM time_billing_release r
          LEFT JOIN time_entry e ON e.id = r.time_entry_id AND e.workspace_id = r.workspace_id
         WHERE r.workspace_id = ? AND r.invoice_line_id IS NOT NULL`;

export interface CeilingBilled {
  /** Net on invoices and drafts, credit notes taken off. */
  billedMinor: number;
  /** The part of it that still stands on drafts. */
  draftMinor: number;
  /** What the hours on those lines were worth and nobody billed (a discount, the Kostendach). */
  notBilledMinor: number;
  /** Hours on invoices in another currency, one total each; left out while there are none. */
  billedElsewhere?: { currency: string; billedMinor: number }[];
}

export function ceilingBilled(ctx: WorkspaceContext, project: Pick<CeilingProject, 'id' | 'currency'>): CeilingBilled {
  const lines = ctx.store.db
    .prepare(
      `SELECT dl.line_total_minor, dl.quantity_milli, dl.unit_price_minor, d.status, d.currency,
              (SELECT COALESCE(SUM(${givenBackSql('cl')}), 0) FROM document_line cl
                 JOIN document cn ON cn.id = cl.document_id AND cn.workspace_id = cl.workspace_id
                WHERE cl.workspace_id = dl.workspace_id AND cn.type = 'credit_note' AND cn.status NOT IN ('draft', 'cancelled')
                  AND cn.credited_document_id = dl.document_id AND cl.credited_line_position = dl.position) AS credited
         FROM document_line dl JOIN document d ON d.id = dl.document_id AND d.workspace_id = dl.workspace_id
        WHERE dl.workspace_id = ? AND d.type = 'invoice' AND d.status <> 'cancelled'
          AND dl.id IN (SELECT h.line_id FROM (${HOURS_LINES_SQL}) h WHERE h.project_id = ?)
          AND NOT EXISTS (SELECT 1 FROM retainer_draws_live dr WHERE dr.workspace_id = dl.workspace_id AND dr.invoice_id = d.id)`,
    )
    .all(ctx.workspaceId, ctx.workspaceId, ctx.workspaceId, project.id) as { line_total_minor: number; quantity_milli: number; unit_price_minor: number; status: string; currency: string; credited: number }[];
  const out: CeilingBilled = { billedMinor: 0, draftMinor: 0, notBilledMinor: 0 };
  const elsewhere = new Map<string, number>();
  for (const l of lines) {
    const net = Math.max(0, l.line_total_minor - l.credited);
    if (l.currency !== project.currency) {
      elsewhere.set(l.currency, (elsewhere.get(l.currency) ?? 0) + net);
      continue;
    }
    out.billedMinor += net;
    if (l.status === 'draft') out.draftMinor += net;
    out.notBilledMinor += lineGross(l.quantity_milli, l.unit_price_minor) - l.line_total_minor;
  }
  if (elsewhere.size > 0) out.billedElsewhere = [...elsewhere].map(([currency, billedMinor]) => ({ currency, billedMinor }));
  return out;
}

export interface CeilingStanding extends CeilingBilled {
  projectId: string;
  currency: string;
  ceilingMinor: number;
  /** Hours recorded and not on an invoice yet, whatever their approval, in the project's currency. */
  openMinor: number;
  /** What can still be billed. */
  restMinor: number;
  /** Recorded work the ceiling no longer pays. */
  overMinor: number;
  /** Billed and open together against the ceiling, in basis points; 10000 for a ceiling of zero with work on it. */
  usedBp: number;
  /** Hours priced in another currency: they cannot be held against this ceiling and are left out of the figures. */
  otherCurrency: number;
}

export function ceilingStanding(ctx: WorkspaceContext, project: CeilingProject): CeilingStanding | null {
  const ceilingMinor = ceilingMinorOf(ctx, project);
  if (ceilingMinor === null) return null;
  const billed = ceilingBilled(ctx, project);
  const covered = mandateCoverage(ctx);
  const rows = (
    ctx.store.db
      .prepare(
        `SELECT te.*, p.contact_id AS project_contact_id FROM time_entry te JOIN project p ON p.id = te.project_id AND p.workspace_id = te.workspace_id
          WHERE te.workspace_id = ? AND te.project_id = ? AND te.billable = 1 AND te.invoice_line_id IS NULL AND te.minutes IS NOT NULL`,
      )
      .all(ctx.workspaceId, project.id) as (Parameters<typeof covered>[0] & Parameters<typeof billedMinutesOf>[1] & { rate_minor: number; rate_currency: string })[]
  ).filter((row) => !covered(row));
  let openMinor = 0;
  let otherCurrency = 0;
  for (const row of rows) {
    if (row.rate_currency === project.currency) openMinor += entryValueMinor(billedMinutesOf(ctx, row), row.rate_minor);
    else otherCurrency += 1;
  }
  const used = billed.billedMinor + openMinor;
  return {
    projectId: project.id,
    currency: project.currency,
    ceilingMinor,
    ...billed,
    openMinor,
    restMinor: Math.max(0, ceilingMinor - billed.billedMinor),
    overMinor: Math.max(0, openMinor - Math.max(0, ceilingMinor - billed.billedMinor)),
    usedBp: ceilingMinor > 0 ? Math.floor((used * 10000) / ceilingMinor) : used > 0 ? 10000 : 0,
    otherCurrency,
  };
}

/** The projects somebody still works on whose recorded work reached `billing.ceiling_alert_percent` of the ceiling. */
export function ceilingsReached(ctx: WorkspaceContext): { id: string; code: string; name: string; standing: CeilingStanding }[] {
  const percent = getSetting<number>(ctx, 'billing.ceiling_alert_percent');
  if (!(percent > 0)) return [];
  const rows = ctx.store.db
    .prepare("SELECT id, code, name, currency, billing_method, ceiling_minor FROM project WHERE workspace_id = ? AND ceiling_minor IS NOT NULL AND status IN ('active', 'on_hold') ORDER BY code")
    .all(ctx.workspaceId) as (CeilingProject & { code: string; name: string })[];
  const reached = rows.flatMap((row) => {
    const standing = ceilingStanding(ctx, row);
    return standing !== null && standing.usedBp >= percent * 100 ? [{ id: row.id, code: row.code, name: row.name, standing }] : [];
  });
  // The ones past their ceiling first, then the nearest to it.
  return reached.sort((a, b) => Number(b.standing.overMinor > 0) - Number(a.standing.overMinor > 0) || b.standing.usedBp - a.standing.usedBp);
}
