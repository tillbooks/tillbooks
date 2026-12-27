/**
 * E02 §11 (D240): the claim loop's outward faces that are not a single claim's write.
 *
 *  - sp-io-export: `exportClaims` writes the claims and their lines as CSV (semicolon, the Swiss Excel
 *    default), self-scoped like the list, amounts in base minor as decimal francs.
 *  - sp-list-bulk-approve (`spesen.bulk_approve` off): `approveMany` runs the ONE approve chokepoint per claim,
 *    four-eyes included, and reports each outcome; a refusal of one claim never stops the others, and nothing is
 *    approved that a single approve would refuse.
 *  - sp-pay-run (`spesen.payment_run`): `claimsForPaymentRun` is the seam the supplier payment run reads when the
 *    setting is `with_bills`: each approved claim with its payee, amount and the account it clears.
 *  - sp-use-billable, sp-use-billed-link: `billableExpenseLines`, `markExpenseLinesBilled` and
 *    `releaseExpenseLineBilling` are the seam area 9 (Projekte) calls to re-bill expenses to a customer. A line is
 *    billed at most once (a unique index), and a cancelled or deleted invoice releases it.
 *
 * §H-TENANT on every query.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { requireString } from '../ledger/inputGuards.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { getSetting } from '../settings/settings.js';
import { listClaims, approveClaim, claimNeedsNotClaimantConfirm } from './claims.js';
import type { ClaimListInput } from './claims.js';
import { plannedOffsetAfter } from './advances.js';
import { formulaSafe } from '../tabular/formulaSafe.js';
import { bookToday } from '../time/day.js';

// --- CSV export -----------------------------------------------------------------------------------

function csvCell(v: unknown): string {
  const t = formulaSafe(v === null || v === undefined ? '' : String(v));
  return /[";\n\r]/.test(t) || t !== String(v ?? '') ? `"${t.replace(/"/g, '""')}"` : t;
}

function francs(minor: unknown): string {
  if (typeof minor !== 'number' || !Number.isFinite(minor)) return '';
  const sign = minor < 0 ? '-' : '';
  const abs = Math.abs(minor);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

export function exportClaims(ctx: WorkspaceContext, input: ClaimListInput): Result {
  const listed = listClaims(ctx, input);
  if (!listed.ok) return listed;
  const claims = (listed as unknown as { claims: Record<string, unknown>[] }).claims;
  const header = ['Nummer', 'Abrechnung', 'Person', 'Monat', 'Status', 'Datum', 'Kategorie', 'Geschäft', 'Betrag', 'Währung', 'Betrag Buchwährung', 'MWST-Code', 'MWST', 'Quittung', 'Projekt'];
  const out: string[] = [header.join(';')];
  for (const c of claims) {
    const lines = (c.lines as Record<string, unknown>[]) ?? [];
    for (const l of lines) {
      out.push(
        [
          c.number, c.title, c.employeeName, c.period, c.status, l.expenseDate, l.category, l.merchant,
          francs(l.amountMinor), l.currency, francs(l.amountBaseMinor), l.taxCode, francs(l.taxAmountMinor),
          l.receiptDocumentId !== null ? 'ja' : l.ownNote !== null ? 'Eigenbeleg' : 'nein', l.projectId,
        ].map(csvCell).join(';'),
      );
    }
  }
  const stamp = bookToday(ctx);
  return ok({ filename: `spesen-${stamp}.csv`, mime: 'text/csv', currency: baseCurrencyOf(ctx), rows: out.length - 1, csv: `${out.join('\r\n')}\r\n` });
}

// --- bulk approve ---------------------------------------------------------------------------------

export interface ApproveManyInput {
  claimIds: string[];
  confirm?: boolean;
  /**
   * Critic 25.11 P6: accepted for older callers and never applied across the batch; a claim that needs it is
   * reported `needs_single_confirm` and approved on its own (`expense_claim_approve`).
   */
  confirmNotClaimant?: boolean;
  reason?: string;
  idempotencyKey: string;
}

export function approveMany(ctx: WorkspaceContext, input: ApproveManyInput): Result {
  const capable = ctx.capabilities.assert('spesen.approve');
  if (!capable.ok) return capable;
  const guard = requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;
  if (getSetting<string>(ctx, 'spesen.bulk_approve') !== 'on') return err('setting_off', { key: 'spesen.bulk_approve', hint: 'approve one claim at a time, or switch on bulk approval in the settings' });
  if (!Array.isArray(input.claimIds) || input.claimIds.length === 0 || input.claimIds.some((id) => typeof id !== 'string' || id === '')) {
    return err('invalid_input', { field: 'claimIds' });
  }
  const ids = [...new Set(input.claimIds)];
  if (ids.length > 100) return err('invalid_input', { field: 'claimIds', reason: 'at most 100 at once' });
  // Each claim goes through approveClaim, the four-eyes chokepoint, under a minted key; the whole call is
  // memoised on its own key, so a replay returns the first answer and approves nothing twice.
  const scopedKey = JSON.stringify(['expense_claim_approve_many', input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'expense_claim_approve_many');
  if (replayed !== undefined) return replayed;
  if (input.confirm !== true) return ok(runMany(ctx, ids, input));
  return ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'expense_claim_approve_many', () => ok(runMany(ctx, ids, input)));
}

function runMany(ctx: WorkspaceContext, ids: string[], input: ApproveManyInput): Record<string, unknown> {
  const results = ids.map((claimId) => {
    // Critic 25.11 P6 (sp-rep-four-eyes): "I am not the claimant" is a statement about ONE person, so it is
    // never applied across a batch. A claim of a person with no linked login (and no submit stamp) is
    // skipped here and approved on its own, where the statement is made for that claim.
    if (claimNeedsNotClaimantConfirm(ctx, claimId)) {
      return { claimId, ok: false, error: 'needs_single_confirm', hint: 'the person has no linked login: approve this claim on its own and confirm there that you are not the claimant' };
    }
    const r = approveClaim(ctx, {
      claimId,
      ...(input.confirm === true ? { confirm: true } : {}),
      ...(typeof input.reason === 'string' ? { reason: input.reason } : {}),
      idempotencyKey: `bulk-approve-${ctx.ids.next('eba')}`,
    });
    const body = r as unknown as Record<string, unknown>;
    return r.ok
      ? { claimId, ok: true, ...(body.postedEntryId !== undefined ? { postedEntryId: body.postedEntryId } : {}), ...(body.preview !== undefined ? { preview: body.preview } : {}) }
      : { claimId, ok: false, error: body.error };
  });
  const approved = results.filter((r) => r.ok && 'postedEntryId' in r).length;
  return { results, approved, refused: results.filter((r) => !r.ok).length, confirmed: input.confirm === true };
}

// --- the payment-run seam -------------------------------------------------------------------------

export interface RunClaim {
  claimId: string;
  employeeId: string;
  payeeContactId: string | null;
  /** What the run pays: the claim total less the open expense advance `reimburseClaim` offsets first. */
  amountMinor: number;
  claimTotalMinor: number;
  advanceOffsetMinor: number;
  approvedAt: string | null;
}

/**
 * sp-pay-run (D240 e11): under `with_bills` the supplier payment run (A14 batches) offers these beside the
 * bills; each still pays through `expense_claim_reimburse`, so 2260, the payee snapshot and the advance offset
 * hold. Under `separate` (default) the seam answers nothing and every claim is paid on its own.
 */
export function claimsForPaymentRun(ctx: WorkspaceContext): RunClaim[] {
  if (getSetting<string>(ctx, 'spesen.payment_run') !== 'with_bills') return [];
  const rows = ctx.store.db
    .prepare(
      `SELECT c.id AS claimId, c.employee_id AS employeeId, COALESCE(c.payee_contact_id, e.contact_id) AS payeeContactId,
              c.total_base_minor AS amountMinor, c.approved_at AS approvedAt
         FROM expense_claim c JOIN employee e ON e.id = c.employee_id AND e.workspace_id = c.workspace_id
        WHERE c.workspace_id = ? AND c.status = 'approved' AND c.total_base_minor > 0
        ORDER BY c.approved_at, c.id`,
    )
    .all(ctx.workspaceId) as Omit<RunClaim, 'claimTotalMinor' | 'advanceOffsetMinor'>[];
  // Critic 25.11 RC2 (class sweep): paid in this order, each claim offsets the person's open expense advance
  // first, so the run pays the rest; a claim the advance covers in full is no payment line at all (it closes
  // on the advance through expense_claim_reimburse) and takes nothing from the advance here.
  const taken = new Map<string, number>();
  const out: RunClaim[] = [];
  for (const r of rows) {
    const offset = plannedOffsetAfter(ctx, r.employeeId, r.amountMinor, taken.get(r.employeeId) ?? 0);
    if (offset >= r.amountMinor) continue;
    taken.set(r.employeeId, (taken.get(r.employeeId) ?? 0) + offset);
    out.push({ ...r, amountMinor: r.amountMinor - offset, claimTotalMinor: r.amountMinor, advanceOffsetMinor: offset });
  }
  return out;
}

// --- the billable seam (area 9 calls it) ----------------------------------------------------------

export interface BillableLine {
  lineId: string;
  claimId: string;
  employeeId: string;
  projectId: string;
  expenseDate: string;
  category: string;
  description: string | null;
  merchant: string | null;
  /** The net cost in base minor (the amount less the reclaimable Vorsteuer), what re-billing starts from. */
  netBaseMinor: number;
  amountBaseMinor: number;
}

/**
 * sp-use-billable, sp-use-project-cost: the lines of APPROVED or paid claims marked billable on a project (or
 * on every project when none is named), not yet on an invoice. A draft or a reversed claim is no cost.
 */
export function billableExpenseLines(ctx: WorkspaceContext, input: { projectId?: string } = {}): BillableLine[] {
  const clauses = ['l.workspace_id = ?', 'l.billable = 1', 'l.project_id IS NOT NULL', "c.status IN ('approved', 'reimbursed')"];
  const params: unknown[] = [ctx.workspaceId];
  if (typeof input.projectId === 'string' && input.projectId !== '') {
    clauses.push('l.project_id = ?');
    params.push(input.projectId);
  }
  clauses.push("NOT EXISTS (SELECT 1 FROM expense_line_billing b WHERE b.workspace_id = l.workspace_id AND b.line_id = l.id AND b.status = 'billed')");
  return ctx.store.db
    .prepare(
      `SELECT l.id AS lineId, l.claim_id AS claimId, c.employee_id AS employeeId, l.project_id AS projectId, l.expense_date AS expenseDate,
              l.category AS category, l.description AS description, l.merchant AS merchant,
              l.amount_base_minor - COALESCE(l.tax_amount_minor, 0) AS netBaseMinor, l.amount_base_minor AS amountBaseMinor
         FROM expense_line l JOIN expense_claim c ON c.id = l.claim_id AND c.workspace_id = l.workspace_id
        WHERE ${clauses.join(' AND ')}
        ORDER BY l.expense_date, l.id`,
    )
    .all(...params) as BillableLine[];
}

/** Claims nobody approved yet that hold a cost of that day or before: a month closed now goes without it. Pay is no cost here. */
export function claimsWaitingUpTo(ctx: WorkspaceContext, day: string): string[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT c.id AS id FROM expense_claim c JOIN expense_line l ON l.workspace_id = c.workspace_id AND l.claim_id = c.id
        WHERE c.workspace_id = ? AND c.status IN ('draft', 'submitted') AND l.expense_date <= ? AND (l.lohnausweis_class IS NULL OR l.lohnausweis_class NOT IN ('salary', 'private'))
        GROUP BY c.id ORDER BY MIN(l.expense_date), c.id`,
    )
    .all(ctx.workspaceId, day) as { id: string }[];
  return rows.map((r) => r.id);
}

/** The cost of a project's expenses (sp-use-project-cost): approved and paid lines, billable or not, net. */
export function projectExpenseCost(ctx: WorkspaceContext, projectId: string): number {
  const row = ctx.store.db
    .prepare(
      `SELECT COALESCE(SUM(l.amount_base_minor - COALESCE(l.tax_amount_minor, 0)), 0) AS net
         FROM expense_line l JOIN expense_claim c ON c.id = l.claim_id AND c.workspace_id = l.workspace_id
        WHERE l.workspace_id = ? AND l.project_id = ? AND c.status IN ('approved', 'reimbursed') AND (l.lohnausweis_class IS NULL OR l.lohnausweis_class <> 'salary')`,
    )
    .get(ctx.workspaceId, projectId) as { net: number };
  return row.net;
}

/**
 * Inside the invoice's own transaction (area 9): mark lines billed on `documentId`. Refuses a line that is not
 * billable, not this workspace's, or already on another live invoice (`already_billed`); the unique index is the
 * backstop. Returns the ids marked.
 */
export function markExpenseLinesBilled(ctx: WorkspaceContext, lineIds: readonly string[], documentId: string): Result {
  const offered = new Set(billableExpenseLines(ctx).map((l) => l.lineId));
  for (const id of lineIds) {
    if (!offered.has(id)) {
      const billed = ctx.store.db
        .prepare("SELECT document_id FROM expense_line_billing WHERE workspace_id = ? AND line_id = ? AND status = 'billed'")
        .get(ctx.workspaceId, id) as { document_id: string } | undefined;
      return billed !== undefined ? err('already_billed', { lineId: id, documentId: billed.document_id }) : err('not_billable', { lineId: id });
    }
  }
  const now = ctx.clock.now();
  for (const id of lineIds) {
    ctx.store.db
      .prepare("INSERT INTO expense_line_billing (id, workspace_id, line_id, document_id, status, created_by, created_at) VALUES (?, ?, ?, ?, 'billed', ?, ?)")
      .run(ctx.ids.next('elb'), ctx.workspaceId, id, documentId, ctx.actor, now);
  }
  return ok({ lineIds: [...lineIds], documentId });
}

/** A cancelled or deleted invoice releases its expense lines (area 9 calls this in that transaction). */
export function releaseExpenseLineBilling(ctx: WorkspaceContext, documentId: string): number {
  const r = ctx.store.db
    .prepare("UPDATE expense_line_billing SET status = 'released', released_at = ? WHERE workspace_id = ? AND document_id = ? AND status = 'billed'")
    .run(ctx.clock.now(), ctx.workspaceId, documentId);
  return r.changes;
}
